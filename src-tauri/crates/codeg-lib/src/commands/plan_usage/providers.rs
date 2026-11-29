//! The Subscription usage page's providers beyond Claude Code and Codex.
//!
//! * **Grok** is asked ([`super::grok`]): the page asks when it opens and on
//!   Refresh. Asking starts Grok for a moment, so an answer is reused for
//!   [`GROK_TTL`] and only one ask runs at a time; the status bar never asks,
//!   it shows the newest answer from the report.
//! * **Every other agent** codeg ran lately reports no limits anywhere codeg
//!   may read them (Pi's provider keys, Gemini CLI, OpenCode, …). Each gets a
//!   row saying so, with what codeg itself counted from its session logs, so
//!   an unknown balance never reads as an empty one.

use std::path::Path;
use std::time::{Duration, Instant};

use chrono::Utc;
use serde::{Deserialize, Serialize};

use super::grok::{self, GrokReadError};
use super::{now_secs, observe_grok_snapshot, PlanUsageSnapshot};
use crate::app_error::AppCommandError;
use crate::db::service::agent_setting_service;
use crate::db::service::token_usage_accounts_service as accounts_service;
use crate::db::AppDatabase;
use crate::models::AgentType;
use crate::web::event_bridge::EventEmitter;

/// How long a Grok answer is reused before the page asks again.
const GROK_TTL: Duration = Duration::from_secs(120);
/// The window the unreported agents' token counts cover.
const UNREPORTED_DAYS: i64 = 30;
/// The recent part of it.
const UNREPORTED_RECENT_DAYS: i64 = 7;

/// Agents whose limits the page reads itself.
const REPORTED_AGENTS: &[&str] = &["claude_code", "codex", "grok"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderReadState {
    /// Numbers came back.
    Ok,
    /// The agent isn't installed here.
    NotInstalled,
    /// Installed, but it has no sign-in to read with.
    NotSignedIn,
    /// The account's team or deployment meters its own use.
    TeamManaged,
    /// This version of the agent has no way to ask.
    Unsupported,
    /// The ask failed (timeout, error, empty answer).
    Failed,
}

/// The newest ask of Grok.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GrokUsageRead {
    pub state: ProviderReadState,
    /// The agent's own words for a state other than `ok`.
    #[serde(default)]
    pub message: Option<String>,
    /// Epoch seconds of the ask.
    pub checked_at: i64,
    /// The answer, on `ok`.
    #[serde(default)]
    pub snapshot: Option<PlanUsageSnapshot>,
}

/// An agent codeg ran lately whose limits nothing reports.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UnreportedAgentUsage {
    pub agent_type: String,
    /// Tokens in the last [`UNREPORTED_RECENT_DAYS`] days, from codeg's own
    /// reading of the session logs.
    pub tokens_7d: u64,
    /// Tokens in the last [`UNREPORTED_DAYS`] days.
    pub tokens_30d: u64,
    /// Sessions with any of those tokens.
    pub sessions_30d: u64,
    /// Epoch seconds of the newest counted turn.
    pub last_used_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProviderUsageReport {
    pub grok: GrokUsageRead,
    pub unreported: Vec<UnreportedAgentUsage>,
}

static GROK_CACHE: std::sync::Mutex<Option<(Instant, GrokUsageRead)>> = std::sync::Mutex::new(None);
/// One ask at a time: a page opened in two windows asks once.
static GROK_ASKING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn cached_grok() -> Option<GrokUsageRead> {
    let guard = GROK_CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard
        .as_ref()
        .filter(|(at, _)| at.elapsed() < GROK_TTL)
        .map(|(_, read)| read.clone())
}

fn remember_grok(read: &GrokUsageRead) {
    *GROK_CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some((Instant::now(), read.clone()));
}

/// The read a finished ask comes to.
pub(crate) fn grok_read_of(
    asked: Result<PlanUsageSnapshot, GrokReadError>,
    checked_at: i64,
) -> GrokUsageRead {
    let (state, message, snapshot) = match asked {
        Ok(snapshot) => (ProviderReadState::Ok, None, Some(snapshot)),
        Err(GrokReadError::NotInstalled(m)) => (ProviderReadState::NotInstalled, Some(m), None),
        Err(GrokReadError::NotSignedIn(m)) => (ProviderReadState::NotSignedIn, Some(m), None),
        Err(GrokReadError::TeamManaged(m)) => (ProviderReadState::TeamManaged, Some(m), None),
        Err(GrokReadError::Unsupported) => (ProviderReadState::Unsupported, None, None),
        Err(GrokReadError::Failed(m)) => (ProviderReadState::Failed, Some(m), None),
    };
    GrokUsageRead {
        state,
        message,
        checked_at,
        snapshot,
    }
}

/// The environment a Grok session launches with. Grok switched off in
/// settings still has a sign-in, so that case falls back to the stored
/// settings alone.
async fn grok_launch_env(db: &AppDatabase, data_dir: &Path) -> Vec<(String, String)> {
    let agent = AgentType::Grok;
    let runtime_env =
        match crate::commands::acp::build_session_runtime_env(db, agent, None, data_dir).await {
            Ok(env) => env,
            Err(_) => {
                let setting = agent_setting_service::get_by_agent_type(&db.conn, agent)
                    .await
                    .ok()
                    .flatten();
                let local = crate::commands::acp::load_agent_local_config_json(agent);
                crate::commands::acp::build_runtime_env_from_setting(
                    agent,
                    setting.as_ref(),
                    local.as_deref(),
                )
            }
        };
    let meta = crate::acp::registry::get_agent_meta(agent);
    let static_env: &[(&'static str, &'static str)] = match meta.distribution {
        crate::acp::registry::AgentDistribution::Npx { env, .. } => env,
        _ => &[],
    };
    crate::acp::connection::merge_agent_env(static_env, &runtime_env, None)
}

async fn ask_grok_now(db: &AppDatabase, data_dir: &Path) -> GrokUsageRead {
    let checked_at = now_secs();
    let meta = crate::acp::registry::get_agent_meta(AgentType::Grok);
    let cmd = match meta.distribution {
        crate::acp::registry::AgentDistribution::Npx { cmd, .. } => cmd,
        _ => "grok",
    };
    let Some(program) = crate::commands::acp::resolve_npx_command_for(AgentType::Grok, cmd).await
    else {
        return grok_read_of(
            Err(GrokReadError::NotInstalled("Grok isn't installed.".into())),
            checked_at,
        );
    };
    let env = grok_launch_env(db, data_dir).await;
    let cwd = dirs::home_dir().unwrap_or_else(|| data_dir.to_path_buf());
    grok_read_of(
        grok::ask_grok(&program, &env, &cwd, checked_at).await,
        checked_at,
    )
}

/// Grok's read: the cached one within [`GROK_TTL`] unless `force`, else a
/// fresh ask. A fresh answer is kept for the report and pushed to every
/// window, so the status bar picks it up too.
async fn grok_read(
    db: &AppDatabase,
    data_dir: &Path,
    emitter: &EventEmitter,
    force: bool,
) -> GrokUsageRead {
    if !force {
        if let Some(read) = cached_grok() {
            return read;
        }
    }
    let _asking = GROK_ASKING.lock().await;
    // Whoever held the lock may have just asked.
    if !force {
        if let Some(read) = cached_grok() {
            return read;
        }
    }
    let read = ask_grok_now(db, data_dir).await;
    if let Some(snapshot) = read.snapshot.clone() {
        observe_grok_snapshot(emitter, snapshot);
    }
    remember_grok(&read);
    read
}

/// The rows for agents with no limits to read: every agent with turn facts
/// in the window except the ones the page reads, largest first.
pub(crate) fn unreported_rows(
    rows: Vec<accounts_service::AgentRecentUsage>,
) -> Vec<UnreportedAgentUsage> {
    rows.into_iter()
        .filter(|r| !REPORTED_AGENTS.contains(&r.agent_type.as_str()))
        .filter(|r| r.tokens > 0)
        .map(|r| UnreportedAgentUsage {
            agent_type: r.agent_type,
            tokens_7d: r.recent_tokens.max(0) as u64,
            tokens_30d: r.tokens.max(0) as u64,
            sessions_30d: r.conversations.max(0) as u64,
            last_used_at: crate::commands::token_usage_accounts::assemble::parse_stored_time(
                r.last_at.as_deref(),
            )
            .map(|t| t.timestamp()),
        })
        .collect()
}

pub async fn get_provider_usage_core(
    db: &AppDatabase,
    data_dir: &Path,
    emitter: &EventEmitter,
    force: bool,
) -> Result<ProviderUsageReport, AppCommandError> {
    let now = Utc::now();
    let (grok, rows) = tokio::join!(
        grok_read(db, data_dir, emitter, force),
        accounts_service::agent_recent_usage(
            &db.conn,
            now - chrono::Duration::days(UNREPORTED_DAYS),
            now - chrono::Duration::days(UNREPORTED_RECENT_DAYS),
        )
    );
    let unreported = unreported_rows(rows.map_err(AppCommandError::from)?);
    Ok(ProviderUsageReport { grok, unreported })
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn get_provider_usage(
    app: tauri::AppHandle,
    db: tauri::State<'_, AppDatabase>,
    force: Option<bool>,
) -> Result<ProviderUsageReport, AppCommandError> {
    use tauri::Manager;
    let data_dir = app
        .path()
        .app_data_dir()
        .map(|p| crate::paths::resolve_effective_data_dir(&p))
        .map_err(|e| AppCommandError::io_error(e.to_string()))?;
    get_provider_usage_core(
        &db,
        &data_dir,
        &EventEmitter::from_app(&app),
        force.unwrap_or(false),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::service::token_usage_service::{self as usage_service, UsageFact};
    use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
    use chrono::DateTime;

    fn fact(key: &str, at: DateTime<Utc>, tokens: i64) -> UsageFact {
        UsageFact {
            turn_key: key.into(),
            occurred_at: at,
            model: None,
            input_tokens: tokens,
            output_tokens: 0,
            cache_creation_tokens: 0,
            cache_read_tokens: 0,
            duration_ms: 0,
        }
    }

    #[tokio::test]
    async fn unreported_agents_are_the_ones_used_lately_without_a_reading() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/w").await;
        let now = Utc::now();
        let pi = seed_conversation(&db, folder, AgentType::Pi).await;
        let pi_old = seed_conversation(&db, folder, AgentType::Pi).await;
        let gemini = seed_conversation(&db, folder, AgentType::Gemini).await;
        let grok = seed_conversation(&db, folder, AgentType::Grok).await;
        let claude = seed_conversation(&db, folder, AgentType::ClaudeCode).await;
        let write = |id: i32, facts: Vec<UsageFact>| {
            let conn = db.conn.clone();
            async move {
                usage_service::replace_conversation_facts(&conn, id, Utc::now(), &facts)
                    .await
                    .unwrap();
            }
        };
        write(
            pi,
            vec![
                fact("a", now - chrono::Duration::days(2), 1_000),
                fact("b", now - chrono::Duration::days(20), 500),
            ],
        )
        .await;
        // Outside the 30 days: not counted at all.
        write(
            pi_old,
            vec![fact("c", now - chrono::Duration::days(45), 9_999)],
        )
        .await;
        write(
            gemini,
            vec![fact("d", now - chrono::Duration::days(10), 300)],
        )
        .await;
        write(
            grok,
            vec![fact("e", now - chrono::Duration::days(1), 50_000)],
        )
        .await;
        write(
            claude,
            vec![fact("f", now - chrono::Duration::days(1), 70_000)],
        )
        .await;

        let rows = accounts_service::agent_recent_usage(
            &db.conn,
            now - chrono::Duration::days(UNREPORTED_DAYS),
            now - chrono::Duration::days(UNREPORTED_RECENT_DAYS),
        )
        .await
        .unwrap();
        let unreported = unreported_rows(rows);
        assert_eq!(
            unreported
                .iter()
                .map(|u| u.agent_type.as_str())
                .collect::<Vec<_>>(),
            ["pi", "gemini"]
        );
        let pi_row = &unreported[0];
        assert_eq!(pi_row.tokens_7d, 1_000);
        assert_eq!(pi_row.tokens_30d, 1_500);
        assert_eq!(pi_row.sessions_30d, 1);
        let last = pi_row.last_used_at.expect("last used");
        assert!((last - (now - chrono::Duration::days(2)).timestamp()).abs() <= 1);
        let gemini_row = &unreported[1];
        assert_eq!(gemini_row.tokens_7d, 0);
        assert_eq!(gemini_row.tokens_30d, 300);
    }

    #[test]
    fn a_read_says_why_it_has_no_numbers() {
        let read = grok_read_of(Err(GrokReadError::Unsupported), 7);
        assert_eq!(read.state, ProviderReadState::Unsupported);
        assert_eq!(read.checked_at, 7);
        assert!(read.snapshot.is_none());
        let read = grok_read_of(Err(GrokReadError::NotSignedIn("sign in".into())), 7);
        assert_eq!(read.state, ProviderReadState::NotSignedIn);
        assert_eq!(read.message.as_deref(), Some("sign in"));
    }

    #[test]
    fn the_report_serializes_in_the_shape_the_frontend_reads() {
        let snapshot = grok::snapshot_from_billing(
            &serde_json::json!({"config": {"creditUsagePercent": 25.0}}),
            3,
        )
        .unwrap();
        let value = serde_json::to_value(ProviderUsageReport {
            grok: grok_read_of(Ok(snapshot), 3),
            unreported: vec![UnreportedAgentUsage {
                agent_type: "pi".into(),
                tokens_7d: 1,
                tokens_30d: 2,
                sessions_30d: 1,
                last_used_at: Some(4),
            }],
        })
        .unwrap();
        assert_eq!(
            value,
            serde_json::json!({
                "grok": {
                    "state": "ok",
                    "message": null,
                    "checked_at": 3,
                    "snapshot": {
                        "agent": "grok",
                        "windows": [{
                            "id": "period",
                            "kind": "other",
                            "label": "",
                            "used_percent": 25.0,
                            "resets_at": null,
                            "window_minutes": null,
                            "observed_at": 3,
                        }],
                        "plan_label": null,
                        "status": "ok",
                        "observed_at": 3,
                        "source": "asked",
                    },
                },
                "unreported": [{
                    "agent_type": "pi",
                    "tokens_7d": 1,
                    "tokens_30d": 2,
                    "sessions_30d": 1,
                    "last_used_at": 4,
                }],
            })
        );
    }
}
