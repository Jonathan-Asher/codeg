//! "Same on all my servers": personal settings saved on every codeg server the
//! desktop app connects to.
//!
//! A codeg's backend settings belong to that codeg: the Mac's own app and the
//! box it opens a remote window onto keep separate `app_metadata` rows and
//! separate key stores. For the settings that are the user's own rather than
//! the machine's (Live feedback, how dictation is cleaned up, …) the Settings
//! window can save to all of them at once.
//!
//! ## How a save travels
//!
//! The desktop app is the hub, because it is the one that holds the saved
//! remote connections:
//!
//! 1. The window saves to the backend it is bound to, through that section's
//!    own endpoint, as it always has.
//! 2. If that backend was a remote server, the same values are written here
//!    too ([`apply_synced_settings`], desktop).
//! 3. Every other saved server gets [`push_synced_settings`] (desktop): the
//!    values are read back from THIS machine and posted to the server's
//!    `apply_synced_settings` endpoint, which runs each section's ordinary
//!    `_core` save — the same write its own settings endpoint makes.
//!
//! Reading from this machine at push time is what lets a push that found a
//! server offline be retried later without the page keeping the values (or a
//! key) around: step 2 already put them here.
//!
//! ## The API key
//!
//! The dictation provider key is read from this machine's key store at push
//! time and only when the caller asks for it ([`DictationKeyAction`]). It goes
//! in the body of the authenticated request to the user's own server (never
//! in a URL), is stored there in that server's key store by the ordinary
//! dictation save, and is never logged: request bodies are not traced, and
//! nothing here formats a section's values. No response carries it back.
//!
//! ## Older servers
//!
//! A server without `apply_synced_settings` answers 501 (codeg's unknown-API
//! answer), 404 or 405. The push then falls back to each section's own
//! settings endpoint, which older builds already have; a section whose
//! endpoint is missing too is reported as unsupported, and a server that took
//! nothing as outdated.

use std::future::Future;

use sea_orm::DatabaseConnection;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::acp::feedback::FeedbackRuntimeConfig;
use crate::acp::prompt_suggestions::{self, PromptSuggestionSettings};
use crate::acp::question::QuestionRuntimeConfig;
use crate::acp::session_info::SessionInfoRuntimeConfig;
use crate::app_error::AppCommandError;
use crate::commands::feedback::{
    load_feedback_settings, set_feedback_settings_core, FeedbackSettings,
};
use crate::commands::question::{
    load_question_settings, set_question_settings_core, QuestionSettings,
};
use crate::commands::session_info::{
    load_session_info_settings, set_session_info_settings_core, SessionInfoSettings,
};
use crate::dictation_refine::{self, DictationRefineSettingsUpdate, KeyStore};
use crate::talk::{load_talk_settings, save_talk_settings, TalkSettings};
use crate::web::event_bridge::EventEmitter;

/// The version of the exchange a server speaks, sent back with every answer.
pub const SETTINGS_SYNC_VERSION: u32 = 1;

/// The API command a server takes a synced save through.
pub const APPLY_COMMAND: &str = "apply_synced_settings";

/// Live feedback (`feedback.enabled`).
pub const SECTION_FEEDBACK: &str = "feedback";
/// The ask-a-question tool (`question.enabled`).
pub const SECTION_QUESTION: &str = "question";
/// The session-info tool (`session_info.enabled`).
pub const SECTION_SESSION_INFO: &str = "session_info";
/// Prompt suggestions after each turn.
pub const SECTION_PROMPT_SUGGESTIONS: &str = "prompt_suggestions";
/// How the agent talks back in Talk mode.
pub const SECTION_TALK: &str = "talk";
/// Dictation clean-up and translation, and its provider key.
pub const SECTION_DICTATION: &str = "dictation";

/// Every section this build can apply and push.
pub const SYNC_SECTIONS: [&str; 6] = [
    SECTION_FEEDBACK,
    SECTION_QUESTION,
    SECTION_SESSION_INFO,
    SECTION_PROMPT_SUGGESTIONS,
    SECTION_TALK,
    SECTION_DICTATION,
];

/// What a push does with the dictation provider key of the selected provider.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DictationKeyAction {
    /// Leave the receiving server's key as it is.
    #[default]
    Skip,
    /// Send this machine's key, when it has one.
    Copy,
    /// Remove the receiving server's key.
    Remove,
}

/// A section a server could not save, with the reason in the user's words.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncSectionFailure {
    pub section: String,
    pub message: String,
}

/// What `apply_synced_settings` answers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplySyncedSettingsResult {
    #[serde(default)]
    pub version: u32,
    #[serde(default)]
    pub applied: Vec<String>,
    /// Sections this server does not know (a newer client sent them).
    #[serde(default)]
    pub unsupported: Vec<String>,
    #[serde(default)]
    pub failed: Vec<SyncSectionFailure>,
}

impl Default for ApplySyncedSettingsResult {
    fn default() -> Self {
        Self {
            version: SETTINGS_SYNC_VERSION,
            applied: Vec::new(),
            unsupported: Vec::new(),
            failed: Vec::new(),
        }
    }
}

/// The body of `apply_synced_settings`: section name → that section's values,
/// in the shape its own settings endpoint takes. Holds a provider key when the
/// dictation section carries one, so it has no derived `Debug`.
#[derive(Default, Deserialize)]
pub struct ApplySyncedSettingsRequest {
    #[serde(default)]
    pub sections: Map<String, Value>,
}

impl std::fmt::Debug for ApplySyncedSettingsRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ApplySyncedSettingsRequest")
            .field("sections", &self.sections.keys().collect::<Vec<_>>())
            .finish()
    }
}

/// What a synced save writes through: the database and the runtime switches
/// the agent-tool sections re-apply on save, the event emitter their settings
/// broadcast goes out on, and the provider key store.
pub struct SyncApplyTargets<'a> {
    pub conn: &'a DatabaseConnection,
    pub emitter: &'a EventEmitter,
    pub feedback: &'a FeedbackRuntimeConfig,
    pub question: &'a QuestionRuntimeConfig,
    pub session_info: &'a SessionInfoRuntimeConfig,
    pub keys: &'a dyn KeyStore,
}

/// Save each section the way its own settings endpoint does. A section that
/// fails does not stop the others; an unknown one is reported, not refused, so
/// a newer client still gets everything this server can take.
pub async fn apply_synced_settings_core(
    targets: &SyncApplyTargets<'_>,
    sections: Map<String, Value>,
) -> ApplySyncedSettingsResult {
    let mut result = ApplySyncedSettingsResult::default();
    for (section, value) in sections {
        match apply_section(targets, &section, value).await {
            Ok(true) => result.applied.push(section),
            Ok(false) => result.unsupported.push(section),
            Err(err) => result.failed.push(SyncSectionFailure {
                section,
                // The message only: a detail can carry a key store's own text.
                message: err.message,
            }),
        }
    }
    // Section names only; the values never reach the log.
    let failed: Vec<&str> = result.failed.iter().map(|f| f.section.as_str()).collect();
    tracing::info!(
        "[settings-sync] applied {:?}, unsupported {:?}, failed {:?}",
        result.applied,
        result.unsupported,
        failed
    );
    result
}

/// `Ok(false)`: a section this build does not know.
async fn apply_section(
    targets: &SyncApplyTargets<'_>,
    section: &str,
    value: Value,
) -> Result<bool, AppCommandError> {
    match section {
        SECTION_FEEDBACK => {
            let settings: FeedbackSettings = read_section(section, value)?;
            set_feedback_settings_core(targets.conn, targets.feedback, targets.emitter, settings)
                .await?;
        }
        SECTION_QUESTION => {
            let settings: QuestionSettings = read_section(section, value)?;
            set_question_settings_core(targets.conn, targets.question, targets.emitter, settings)
                .await?;
        }
        SECTION_SESSION_INFO => {
            let settings: SessionInfoSettings = read_section(section, value)?;
            set_session_info_settings_core(
                targets.conn,
                targets.session_info,
                targets.emitter,
                settings,
            )
            .await?;
        }
        SECTION_PROMPT_SUGGESTIONS => {
            let settings: PromptSuggestionSettings = read_section(section, value)?;
            prompt_suggestions::save_settings(targets.conn, settings).await?;
        }
        SECTION_TALK => {
            let settings: TalkSettings = read_section(section, value)?;
            save_talk_settings(targets.conn, settings).await?;
        }
        SECTION_DICTATION => {
            let update: DictationRefineSettingsUpdate = read_section(section, value)?;
            dictation_refine::save_settings(targets.conn, targets.keys, update).await?;
        }
        _ => return Ok(false),
    }
    Ok(true)
}

/// Parse one section. serde's own message is left out: it can quote the value
/// it choked on, and the dictation section may hold a key.
fn read_section<T: DeserializeOwned>(section: &str, value: Value) -> Result<T, AppCommandError> {
    serde_json::from_value(value).map_err(|_| {
        AppCommandError::invalid_input(format!("The {section} settings could not be read"))
    })
}

fn section_value<T: Serialize>(section: &str, value: &T) -> Result<Value, AppCommandError> {
    serde_json::to_value(value).map_err(|e| {
        AppCommandError::invalid_input(format!("Failed to serialize the {section} settings"))
            .with_detail(e.to_string())
    })
}

/// This machine's stored values for `sections`, in the shape each section's
/// settings endpoint takes. The dictation section carries the selected
/// provider's key only as `key_action` asks.
pub async fn collect_local_sections(
    conn: &DatabaseConnection,
    keys: &dyn KeyStore,
    sections: &[String],
    key_action: DictationKeyAction,
) -> Result<Map<String, Value>, AppCommandError> {
    let mut out = Map::new();
    for section in sections {
        let value = match section.as_str() {
            SECTION_FEEDBACK => section_value(section, &load_feedback_settings(conn).await)?,
            SECTION_QUESTION => section_value(section, &load_question_settings(conn).await)?,
            SECTION_SESSION_INFO => {
                section_value(section, &load_session_info_settings(conn).await)?
            }
            SECTION_PROMPT_SUGGESTIONS => {
                section_value(section, &prompt_suggestions::load_settings(conn).await)?
            }
            SECTION_TALK => section_value(section, &load_talk_settings(conn).await)?,
            SECTION_DICTATION => local_dictation_section(conn, keys, key_action).await?,
            other => {
                return Err(AppCommandError::invalid_input(format!(
                    "Unknown settings section \"{other}\""
                )))
            }
        };
        out.insert(section.clone(), value);
    }
    Ok(out)
}

async fn local_dictation_section(
    conn: &DatabaseConnection,
    keys: &dyn KeyStore,
    key_action: DictationKeyAction,
) -> Result<Value, AppCommandError> {
    let settings = dictation_refine::load_settings(conn).await;
    let provider = settings.provider;
    let mut value = section_value(SECTION_DICTATION, &settings)?;
    let Value::Object(fields) = &mut value else {
        return Err(AppCommandError::invalid_input(
            "Failed to serialize the dictation settings",
        ));
    };
    let key = match key_action {
        DictationKeyAction::Skip => None,
        DictationKeyAction::Remove => Some(String::new()),
        DictationKeyAction::Copy => keys.get(provider).map_err(|e| {
            AppCommandError::io_error(format!(
                "Could not read the {} key on this machine",
                provider.label()
            ))
            .with_detail(e)
        })?,
    };
    if let Some(key) = key {
        fields.insert("apiKey".into(), Value::String(key));
        fields.insert("keyProvider".into(), Value::String(provider.id().into()));
    }
    Ok(value)
}

// ── Pushing to another server ──

/// One answer from a server, as the push reads it.
#[derive(Debug, Clone)]
pub struct SyncHttpReply {
    pub status: u16,
    pub body: Vec<u8>,
}

/// How a push to one server went.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncPushStatus {
    /// Every section was saved.
    Ok,
    /// Some were; the rest are in `unsupported` or `failed`.
    Partial,
    /// No answer (offline, asleep, a tunnel down). Worth trying again later.
    Unreachable,
    /// An older build that has none of these settings endpoints.
    Outdated,
    /// The server refused the saved connection's token.
    Unauthorized,
    /// The server answered with an error for every section.
    Failed,
}

/// What `push_synced_settings` returns for one server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPushOutcome {
    pub status: SyncPushStatus,
    pub applied: Vec<String>,
    pub unsupported: Vec<String>,
    pub failed: Vec<SyncSectionFailure>,
    /// The server has no `apply_synced_settings`: the sections went through
    /// their own settings endpoints.
    pub legacy: bool,
    pub message: Option<String>,
}

impl SyncPushOutcome {
    fn from_parts(
        applied: Vec<String>,
        unsupported: Vec<String>,
        failed: Vec<SyncSectionFailure>,
        legacy: bool,
    ) -> Self {
        let status = if unsupported.is_empty() && failed.is_empty() {
            SyncPushStatus::Ok
        } else if !applied.is_empty() {
            SyncPushStatus::Partial
        } else if failed.is_empty() {
            SyncPushStatus::Outdated
        } else {
            SyncPushStatus::Failed
        };
        let message = failed.first().map(|f| f.message.clone());
        Self {
            status,
            applied,
            unsupported,
            failed,
            legacy,
            message,
        }
    }

    fn stopped(
        status: SyncPushStatus,
        applied: Vec<String>,
        legacy: bool,
        message: Option<String>,
    ) -> Self {
        Self {
            status,
            applied,
            unsupported: Vec::new(),
            failed: Vec::new(),
            legacy,
            message,
        }
    }
}

enum ReplyKind {
    Answer(Vec<u8>),
    /// The server has no such endpoint.
    Missing,
    Unreachable(String),
    Unauthorized,
    Error(String),
}

fn classify(reply: Result<SyncHttpReply, String>) -> ReplyKind {
    let reply = match reply {
        Ok(reply) => reply,
        Err(detail) => return ReplyKind::Unreachable(detail),
    };
    match reply.status {
        200..=299 => ReplyKind::Answer(reply.body),
        401 => ReplyKind::Unauthorized,
        // 501 is codeg's own answer to an API it does not have
        // (`api_not_found`); 404 and 405 are what a proxy in front says.
        404 | 405 | 501 => ReplyKind::Missing,
        status => match serde_json::from_slice::<AppCommandError>(&reply.body) {
            Ok(err) => ReplyKind::Error(err.message),
            // A tunnel or proxy that could not reach codeg behind it.
            Err(_) if status >= 500 => ReplyKind::Unreachable(format!("HTTP {status}")),
            Err(_) => ReplyKind::Error(format!("The server answered HTTP {status}")),
        },
    }
}

/// The section's own settings endpoint and body, for a server older than
/// `apply_synced_settings`. The bodies are what the settings pages send.
fn legacy_request(section: &str, value: Value) -> Option<(&'static str, Value)> {
    let command = match section {
        SECTION_FEEDBACK => "set_feedback_settings",
        SECTION_QUESTION => "set_question_settings",
        SECTION_SESSION_INFO => "set_session_info_settings",
        SECTION_PROMPT_SUGGESTIONS => "update_prompt_suggestion_settings",
        SECTION_TALK => "update_talk_settings",
        // Its fields are the body itself, not wrapped in `settings`.
        SECTION_DICTATION => return Some(("update_dictation_refine_settings", value)),
        _ => return None,
    };
    Some((command, json!({ "settings": value })))
}

/// Send `sections` to one server through `send` (command, JSON body → the
/// server's answer, or why there was none) and say how it went.
pub async fn push_sections<F, Fut>(send: F, sections: Map<String, Value>) -> SyncPushOutcome
where
    F: Fn(&'static str, Value) -> Fut,
    Fut: Future<Output = Result<SyncHttpReply, String>>,
{
    if sections.is_empty() {
        return SyncPushOutcome::from_parts(Vec::new(), Vec::new(), Vec::new(), false);
    }
    let body = json!({ "sections": sections.clone() });
    match classify(send(APPLY_COMMAND, body).await) {
        ReplyKind::Answer(bytes) => {
            match serde_json::from_slice::<ApplySyncedSettingsResult>(&bytes) {
                Ok(result) => SyncPushOutcome::from_parts(
                    result.applied,
                    result.unsupported,
                    result.failed,
                    false,
                ),
                Err(_) => SyncPushOutcome::stopped(
                    SyncPushStatus::Failed,
                    Vec::new(),
                    false,
                    Some("The server's answer could not be read".into()),
                ),
            }
        }
        ReplyKind::Missing => push_legacy(&send, sections).await,
        ReplyKind::Unreachable(detail) => {
            SyncPushOutcome::stopped(SyncPushStatus::Unreachable, Vec::new(), false, Some(detail))
        }
        ReplyKind::Unauthorized => {
            SyncPushOutcome::stopped(SyncPushStatus::Unauthorized, Vec::new(), false, None)
        }
        ReplyKind::Error(message) => {
            SyncPushOutcome::stopped(SyncPushStatus::Failed, Vec::new(), false, Some(message))
        }
    }
}

async fn push_legacy<F, Fut>(send: &F, sections: Map<String, Value>) -> SyncPushOutcome
where
    F: Fn(&'static str, Value) -> Fut,
    Fut: Future<Output = Result<SyncHttpReply, String>>,
{
    let mut applied = Vec::new();
    let mut unsupported = Vec::new();
    let mut failed = Vec::new();
    for (section, value) in sections {
        let Some((command, body)) = legacy_request(&section, value) else {
            unsupported.push(section);
            continue;
        };
        match classify(send(command, body).await) {
            ReplyKind::Answer(_) => applied.push(section),
            ReplyKind::Missing => unsupported.push(section),
            // The server went away part-way: what it took stays taken, and the
            // whole push is tried again later (every save here is idempotent).
            ReplyKind::Unreachable(detail) => {
                return SyncPushOutcome::stopped(
                    SyncPushStatus::Unreachable,
                    applied,
                    true,
                    Some(detail),
                )
            }
            ReplyKind::Unauthorized => {
                return SyncPushOutcome::stopped(SyncPushStatus::Unauthorized, applied, true, None)
            }
            ReplyKind::Error(message) => failed.push(SyncSectionFailure { section, message }),
        }
    }
    SyncPushOutcome::from_parts(applied, unsupported, failed, true)
}

// ── Desktop commands ──

#[cfg(feature = "tauri-runtime")]
mod desktop {
    use std::sync::Arc;
    use std::time::Duration;

    use serde_json::{Map, Value};
    use tauri::State;

    use super::{
        apply_synced_settings_core, collect_local_sections, push_sections,
        ApplySyncedSettingsResult, DictationKeyAction, SyncApplyTargets, SyncHttpReply,
        SyncPushOutcome,
    };
    use crate::acp::feedback::FeedbackRuntimeConfig;
    use crate::acp::question::QuestionRuntimeConfig;
    use crate::acp::session_info::SessionInfoRuntimeConfig;
    use crate::app_error::AppCommandError;
    use crate::commands::remote_proxy::{request_error_detail, RemoteProxyState};
    use crate::db::service::remote_workspace_connection_service;
    use crate::db::AppDatabase;
    use crate::dictation_refine::KeyringKeys;
    use crate::models::ToHeaderMap;
    use crate::web::event_bridge::EventEmitter;

    /// One push call's deadline: long enough for a slow tunnel, short enough
    /// that an asleep server reads as "not reachable" while the user waits.
    const PUSH_TIMEOUT: Duration = Duration::from_secs(20);

    /// Write a synced save that was made on a remote server here too. The
    /// values are what that server stored, plus a key the user typed.
    #[tauri::command]
    pub async fn apply_synced_settings(
        app: tauri::AppHandle,
        db: State<'_, AppDatabase>,
        feedback: State<'_, FeedbackRuntimeConfig>,
        question: State<'_, QuestionRuntimeConfig>,
        session_info: State<'_, SessionInfoRuntimeConfig>,
        sections: Map<String, Value>,
    ) -> Result<ApplySyncedSettingsResult, AppCommandError> {
        let emitter = EventEmitter::from_app(&app);
        let targets = SyncApplyTargets {
            conn: &db.conn,
            emitter: &emitter,
            feedback: &feedback,
            question: &question,
            session_info: &session_info,
            keys: &KeyringKeys,
        };
        Ok(apply_synced_settings_core(&targets, sections).await)
    }

    /// Copy this machine's stored values for `sections` to the saved remote
    /// server `connection_id`, over its authenticated API.
    #[tauri::command]
    pub async fn push_synced_settings(
        db: State<'_, AppDatabase>,
        proxy: State<'_, Arc<RemoteProxyState>>,
        connection_id: i32,
        sections: Vec<String>,
        dictation_key: Option<DictationKeyAction>,
    ) -> Result<SyncPushOutcome, AppCommandError> {
        let conn = remote_workspace_connection_service::get(&db.conn, connection_id)
            .await
            .map_err(AppCommandError::db)?
            .ok_or_else(|| {
                AppCommandError::not_found(format!("Remote connection {connection_id} not found"))
            })?;
        let values = collect_local_sections(
            &db.conn,
            &KeyringKeys,
            &sections,
            dictation_key.unwrap_or_default(),
        )
        .await?;

        let base = conn.base_url.trim_end_matches('/').to_string();
        let token = conn.token.trim().to_string();
        let headers = conn.headers.to_header_map();
        let http = proxy.http_client().clone();
        let send = |command: &'static str, body: Value| {
            let request = http
                .post(format!("{base}/api/{command}"))
                .bearer_auth(&token)
                .headers(headers.clone())
                .json(&body)
                .timeout(PUSH_TIMEOUT);
            async move {
                let response = request.send().await.map_err(|e| request_error_detail(&e))?;
                let status = response.status().as_u16();
                let body = response
                    .bytes()
                    .await
                    .map_err(|e| request_error_detail(&e))?;
                Ok::<_, String>(SyncHttpReply {
                    status,
                    body: body.to_vec(),
                })
            }
        };
        let outcome = push_sections(send, values).await;
        tracing::info!(
            "[settings-sync] push to connection {connection_id}: {:?} (applied {:?}, unsupported {:?}, legacy {})",
            outcome.status,
            outcome.applied,
            outcome.unsupported,
            outcome.legacy
        );
        Ok(outcome)
    }
}

#[cfg(feature = "tauri-runtime")]
pub use desktop::*;

#[cfg(test)]
mod tests;
